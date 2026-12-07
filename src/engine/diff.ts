import type { JsonObject } from "./jsonrpc.js"

function lines(text: string): string[] {
  const split = text.split("\n")
  return text.endsWith("\n") ? split.slice(0, -1) : split
}

export function hunk(oldText: string, newText: string): JsonObject {
  const removed = lines(oldText)
  const added = lines(newText)
  return {
    oldStart: 1,
    oldLines: removed.length,
    newStart: 1,
    newLines: added.length,
    lines: [...removed.map((line) => `-${line}`), ...added.map((line) => `+${line}`)],
  }
}

export function unifiedDiff(oldText: string, newText: string): string {
  const patch = hunk(oldText, newText)
  const body = (patch["lines"] as string[]).join("\n")
  return `@@ -1,${String(patch["oldLines"])} +1,${String(patch["newLines"])} @@\n${body}\n`
}
