import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import {
  FAKE_MODELS,
  type FakeProvider,

  fakeProvider,
  fingerprint,
  seededUsage,
} from "../src/fixture/provider.js"



const records = (provider: FakeProvider): any[] => provider.seen()

function sse(text: string): any[] {
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1]
      const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? "null")
      return { event, data }
    })
}

async function anthropic(provider: FakeProvider, key: string, text: string, extra: object = {}): Promise<Response> {
  return fetch(`${provider.anthropicBaseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: FAKE_MODELS.anthropic,
      max_tokens: 64,
      messages: [{ role: "user", content: text }],
      ...extra,
    }),
  })
}

async function responses(provider: FakeProvider, key: string, text: string, extra: object = {}): Promise<Response> {
  return fetch(`${provider.openaiBaseUrl}/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: FAKE_MODELS.responses,
      input: [{ role: "user", content: [{ type: "input_text", text }] }],
      ...extra,
    }),
  })
}

test("anthropic streaming answers SSE with usage split across start and delta", async (t) => {
  const provider = await fakeProvider({ seed: 7 })
  t.after(() => provider.close())
  const key = provider.key("red")
  const res = await anthropic(provider, key, "hello there", {
    stream: true,
    tools: [{ type: "web_search_20250305", name: "web_search" }],
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("request-id"), "req_fake_1")
  const events = sse(await res.text())
  assert.deepEqual(
    events.map((entry) => entry.event).filter((name) => name !== "content_block_delta"),
    [
      "message_start",
      "content_block_start",
      "ping",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ],
  )
  const [record] = records(provider)
  const expected = seededUsage(7, 1, "anthropic", "hello there".length)
  assert.equal(events[0].data.message.usage.input_tokens, expected.input)
  assert.equal(events[0].data.message.usage.cache_read_input_tokens, expected.cacheRead)
  const delta = events.find((entry) => entry.event === "message_delta").data
  assert.equal(delta.usage.output_tokens, expected.output)
  assert.equal(delta.usage.server_tool_use.web_search_requests, 1)
  assert.equal(record.account, "red")
  assert.equal(record.credential, "known")
  assert.equal(record.fingerprint, fingerprint(key))
  assert.equal(record.headers["x-api-key"], key)
  assert.equal(record.path, "/anthropic/v1/messages")
  assert.equal(record.body.model, FAKE_MODELS.anthropic)
  assert.equal(record.stream, true)
  assert.equal(record.status, 200)
})

test("responses streaming ends with response.completed carrying usage", async (t) => {
  const provider = await fakeProvider({ seed: 3 })
  t.after(() => provider.close())
  const key = provider.key("org")
  const res = await responses(provider, key, "plan it", {
    stream: true,
    tools: [{ type: "web_search" }],
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("x-request-id"), "req_fake_1")
  const events = sse(await res.text())
  assert.equal(events[0].event, "response.created")
  const done = events.at(-1)
  assert.equal(done.event, "response.completed")
  assert.deepEqual(
    events.map((entry) => entry.data.sequence_number),
    events.map((_, at) => at),
  )
  const expected = seededUsage(3, 1, "responses", "plan it".length)
  assert.equal(done.data.response.usage.input_tokens, expected.input + expected.cacheRead)
  assert.equal(
    done.data.response.usage.input_tokens_details.cached_tokens,
    expected.cacheRead,
  )
  assert.equal(
    done.data.response.usage.output_tokens_details.reasoning_tokens,
    expected.reasoning,
  )
  assert.equal(done.data.response.output[0].type, "web_search_call")
  const text = events
    .filter((entry) => entry.event === "response.output_text.delta")
    .map((entry) => entry.data.delta)
    .join("")
  assert.equal(text, "fake reply to: plan it")
  assert.equal(records(provider)[0].headers.authorization, `Bearer ${key}`)
})

test("unprefixed upstream paths answer too, and JSON when not streaming", async (t) => {
  const provider = await fakeProvider()
  t.after(() => provider.close())
  const key = provider.key("red")
  const res = await fetch(`${provider.url}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify({
      model: FAKE_MODELS.anthropic,
      messages: [{ role: "user", content: "hi" }],
    }),
  })
  const body = (await res.json()) as any
  assert.equal(body.content[0].text, "fake reply to: hi")
  const openai = await fetch(`${provider.url}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: FAKE_MODELS.responses, input: "hi" }),
  })
  assert.equal(((await openai.json()) as any).status, "completed")
})

test("an unknown, revoked or missing credential is a 401 recorded as such", async (t) => {
  const provider = await fakeProvider()
  t.after(() => provider.close())
  const key = provider.key("red")
  provider.revoke(key)
  assert.equal((await anthropic(provider, key, "a")).status, 401)
  assert.equal((await anthropic(provider, "sk-other", "b")).status, 401)
  const none = await fetch(`${provider.openaiBaseUrl}/responses`, {
    method: "POST",
    body: "{}",
  })
  assert.equal(none.status, 401)
  assert.deepEqual(
    records(provider).map((record) => [record.credential, record.status, record.account]),
    [
      ["unknown", 401, null],
      ["unknown", 401, null],
      ["none", 401, null],
    ],
  )
})

test("listing models needs a known key, as the real APIs do", async (t) => {
  const provider = await fakeProvider()
  t.after(() => provider.close())
  const key = provider.key("red")
  const list = (headers: Record<string, string>, path = "/v1/models"): Promise<number> =>
    fetch(`${provider.url}${path}`, { headers }).then((res) => res.status)
  assert.equal(await list({ "x-api-key": key }), 200)
  assert.equal(await list({ authorization: `Bearer ${key}` }, "/openai/v1/models"), 200)
  assert.equal(await list({}), 401)
  assert.equal(await list({ "x-api-key": "sk-other" }), 401)
  provider.revoke(key)
  assert.equal(await list({ "x-api-key": key }), 401)
})

test("fail answers the status the given number of times, 429 with retry-after", async (t) => {
  const provider = await fakeProvider()
  t.after(() => provider.close())
  const key = provider.key("red")
  provider.fail("", { status: 401 })
  provider.fail("slow", { status: 429, times: 2, retryAfterSeconds: 2 })
  provider.fail("deny", { status: 403 })
  assert.equal((await anthropic(provider, key, "first")).status, 401)
  assert.equal((await anthropic(provider, key, "first")).status, 200)
  const limited = await responses(provider, key, "slow down")
  assert.equal(limited.status, 429)
  assert.equal(limited.headers.get("retry-after"), "2")
  assert.equal(limited.headers.get("anthropic-ratelimit-requests-remaining"), "0")
  assert.equal((await responses(provider, key, "slow down")).status, 429)
  assert.equal((await responses(provider, key, "slow down")).status, 200)
  assert.equal((await anthropic(provider, key, "deny me")).status, 403)
  assert.equal((await anthropic(provider, key, "deny me")).status, 200)
  assert.deepEqual(
    records(provider).map((record) => record.status),
    [401, 200, 429, 429, 200, 403, 200],
  )
  assert.equal(records(provider)[0].usage, null)
  assert.throws(() => provider.fail("", { status: 200 }))
})

test("cut ends the stream mid-message and records it", async (t) => {
  const provider = await fakeProvider()
  t.after(() => provider.close())
  const key = provider.key("red")
  provider.cut("cut me", { afterEvents: 2 })
  const res = await anthropic(provider, key, "cut me", { stream: true })
  const text = await res.text().catch(() => "")
  const events = sse(text)
  assert.ok(events.length <= 2)
  assert.ok(!events.some((entry) => entry.event === "message_delta"))
  const [record] = records(provider)
  assert.equal(record.cut, true)
  assert.ok(record.usage)
})

test("hold parks the request until release", async (t) => {
  const provider = await fakeProvider()
  t.after(() => provider.close())
  const key = provider.key("red")
  const held = provider.hold("wait")
  const pending = anthropic(provider, key, "wait here")
  const reached = await held.reached
  assert.equal(reached?.text, "wait here")
  assert.equal(records(provider)[0].status, null)
  held.release()
  assert.equal((await pending).status, 200)
  assert.equal(records(provider)[0].status, 200)
})

test("close releases a held request and leaves nothing listening", async () => {
  const provider = await fakeProvider()
  const key = provider.key("red")
  const held = provider.hold("")
  const pending = anthropic(provider, key, "x").catch((error: unknown) => error)
  await held.reached
  await provider.close()
  await pending
  await assert.rejects(fetch(`${provider.url}/v1/models`))
})

test("usage overrides the seeded usage for matching requests", async (t) => {
  const provider = await fakeProvider()
  t.after(() => provider.close())
  const key = provider.key("red")
  provider.usage("big", { input: 5000, cacheRead: 0 })
  const body = (await (await anthropic(provider, key, "big one")).json()) as any
  assert.equal(body.usage.input_tokens, 5000)
  assert.equal(body.usage.cache_read_input_tokens, 0)
})

test("usage is a function of seed, sequence, api and text length", () => {
  assert.deepEqual(seededUsage(1, 2, "anthropic", 5), seededUsage(1, 2, "anthropic", 5))
  assert.notDeepEqual(
    seededUsage(1, 2, "anthropic", 5),
    seededUsage(2, 2, "anthropic", 5),
  )
  assert.equal(seededUsage(1, 2, "anthropic", 5).reasoning, 0)
})

test("priceBook writes a row for each fake model", async (t) => {
  const provider = await fakeProvider({ seed: 4 })
  t.after(() => provider.close())
  const path = provider.priceBook(
    join(mkdtempSync(join(tmpdir(), "prices-")), "prices.json"),
  )
  const book = JSON.parse(readFileSync(path, "utf8"))
  assert.equal(book.version, "fake-4")
  assert.deepEqual(
    book.models.map((row: { provider: string; model: string }) => [row.provider, row.model]),
    [
      ["anthropic", FAKE_MODELS.anthropic],
      ["openai", FAKE_MODELS.responses],
    ],
  )
})

test("fail answers any error status in the provider's own error shape", async (t) => {
  const provider = await fakeProvider()
  t.after(() => provider.close())
  const key = provider.key("red")
  provider.fail("teapot", { status: 418 })
  provider.fail("overloaded", { status: 529 })
  const teapot = await anthropic(provider, key, "teapot")
  assert.equal(teapot.status, 418)
  assert.deepEqual(await teapot.json(), { type: "error", error: { type: "api_error", message: "fake 418" } })
  const overloaded = await responses(provider, key, "overloaded")
  assert.equal(overloaded.status, 529)
  assert.equal(((await overloaded.json()) as any).error.type, "overloaded_error")
})
