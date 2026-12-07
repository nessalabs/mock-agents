import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { EVAL_CAPABILITIES, isCapability } from "../src/eval/capabilities.js"
import { MODEL_CAPABILITIES } from "../src/model/capabilities.js"

const read = (path: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8"))
const manifest = (owner: string) => (read(`../../capabilities/${owner}.json`) as { capabilities: string[] }).capabilities
const packageFiles = (read("../../package.json") as { files: string[] }).files

for (const [owner, provided] of [["eval", EVAL_CAPABILITIES], ["model", MODEL_CAPABILITIES]] as const) {
  test(`the ${owner} manifest lists exactly what ${owner} provides, by known names`, () => {
    const listed = manifest(owner)
    for (const name of listed) assert.ok(isCapability(name), name)
    assert.deepEqual([...listed].sort(), [...provided].sort())
    assert.equal(new Set(listed).size, listed.length)
  })
}

test("the two owners never list the same capability", () => {
  const both = manifest("eval").filter((name) => manifest("model").includes(name))
  assert.deepEqual(both, [])
})

test("the manifests ship in the package", () => {
  assert.ok(packageFiles.includes("capabilities"))
})
