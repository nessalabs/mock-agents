import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { JsonObject } from "../src/engine/jsonrpc.js"
import { Client, cli, command, folder } from "./client.js"

function launcher(agent: string, version: string | undefined): string {
  const file = join(folder("launcher"), agent)
  writeFileSync(file, `#!/bin/sh\nMOCK_AGENTS_LAUNCHER="$0" exec "${process.execPath}" "${cli(agent)}" "$@"\n`)
  chmodSync(file, 0o755)
  if (version !== undefined) writeFileSync(`${file}.version`, `${version}\n`)
  return file
}

function versionOf(file: string): string {
  const result = spawnSync(file, ["--version"], { env: {}, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

test("--version without a sidecar keeps the mock's own answer", () => {
  const { code, stdout } = command("opencode", ["--version"], { MOCK_AGENTS_LAUNCHER: "" })
  assert.equal(code, 0)
  assert.match(stdout, /mock of/)
})

test("--version answers the sidecar beside the launcher in the vendor's format, with a cleared environment", () => {
  assert.equal(versionOf(launcher("opencode", "1.18.40")), "1.18.40")
  assert.equal(versionOf(launcher("kiro", "3.9.1")), "kiro-cli 3.9.1")
  assert.equal(versionOf(launcher("claude", "2.1.300")), "2.1.300 (Claude Code)")
  assert.equal(versionOf(launcher("codex", "0.160.0")), "codex-cli 0.160.0")
})

test("two launchers on two paths answer their own versions", () => {
  assert.equal(versionOf(launcher("opencode", "1.18.31")), "1.18.31")
  assert.equal(versionOf(launcher("opencode", "1.18.32")), "1.18.32")
})

test("a sidecar that holds no version is refused", () => {
  const file = launcher("opencode", "not a version")
  const result = spawnSync(file, ["--version"], { env: {}, encoding: "utf8" })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /does not hold a version/)
})

test("a direct agent's initialize names the sidecar's version, and without one the recording's", async () => {
  for (const [agent, version, expected] of [
    ["opencode", "1.18.40", "1.18.40"],
    ["kiro", "3.9.1", "3.9.1"],
  ] as const) {
    const file = launcher(agent, version)
    const client = new Client(agent, ["--assume-signed-in"], { MOCK_AGENTS_LAUNCHER: file })
    const init = (await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as JsonObject
    assert.equal((init["agentInfo"] as JsonObject)["version"], expected)
    await client.stop()
  }
  const plain = new Client("opencode", ["--assume-signed-in"], {})
  const init = (await plain.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as JsonObject
  assert.equal((init["agentInfo"] as JsonObject)["version"], "1.18.31")
  await plain.stop()
})
