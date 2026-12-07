import test from "node:test"
import assert from "node:assert/strict"
import OpenAI from "openai"
import Anthropic from "@anthropic-ai/sdk"
import { GoogleGenAI } from "@google/genai"
import { mockApi, ModelApi, callTool, reply, fail, AgentError } from "../src/index.js"

const args = { query: "test" }
function script(model: { next(step: ReturnType<typeof reply>): void }) {
  model.next(reply("a", "b"))
  model.next(callTool("lookup", args))
  model.next(reply("found"))
  model.next(fail(AgentError.UsageLimit))
}

test("OpenAI SDK consumes Chat Completions chunks and submits the tool result", async () => {
  await using model = await mockApi({ format: ModelApi.OpenAIChatCompletions })
  script(model)
  const client = new OpenAI({ apiKey: "fixture", baseURL: model.baseURL, maxRetries: 0 })
  const base = { model: "fixture", messages: [{ role: "user" as const, content: "hello" }] }
  const stream = await client.chat.completions.create({ ...base, stream: true })
  let text = ""
  for await (const event of stream) text += event.choices[0]?.delta.content ?? ""
  assert.equal(text, "ab")
  const result = await client.chat.completions.create(base)
  const message = result.choices[0]!.message,
    call = message.tool_calls![0]!
  assert.equal(call.type, "function")
  if (call.type !== "function") throw Error("Expected a function call")
  assert.deepEqual(JSON.parse(call.function.arguments), args)
  const followup = await client.chat.completions.create({
    ...base,
    messages: [...base.messages, message, { role: "tool", tool_call_id: call.id, content: "unique result" }],
  })
  assert.equal(followup.choices[0]?.message.content, "found")
  await assert.rejects(client.chat.completions.create(base), { status: 429 })
  assert.match(JSON.stringify(model.calls[2]?.body), /unique result/)
})

test("OpenAI SDK consumes Responses events and returns the function output", async () => {
  await using model = await mockApi({ format: ModelApi.OpenAIResponses })
  script(model)
  const client = new OpenAI({ apiKey: "fixture", baseURL: model.baseURL, maxRetries: 0 })
  const base = { model: "fixture", input: "hello" }
  let text = ""
  for await (const event of await client.responses.create({ ...base, stream: true })) {
    if (event.type === "response.output_text.delta") text += event.delta
  }
  assert.equal(text, "ab")
  const res = await client.responses.create(base),
    call = res.output[0]!
  assert.equal(call.type, "function_call")
  if (call.type !== "function_call") throw Error("Expected a function call")
  assert.deepEqual(JSON.parse(call.arguments), args)
  const next = await client.responses.create({
    model: "fixture",
    previous_response_id: res.id,
    input: [{ type: "function_call_output", call_id: call.call_id, output: "unique result" }],
  })
  assert.equal(next.output_text, "found")
  await assert.rejects(client.responses.create(base), { status: 429 })
  assert.match(JSON.stringify(model.calls[2]?.body), /unique result/)
})

test("Anthropic SDK consumes Messages events and returns a tool result", async () => {
  await using model = await mockApi({ format: ModelApi.AnthropicMessages })
  script(model)
  const client = new Anthropic({ apiKey: "fixture", baseURL: model.baseURL, maxRetries: 0 })
  const base = { model: "fixture", max_tokens: 100, messages: [{ role: "user" as const, content: "hello" }] }
  const streamed = await client.messages.stream(base).finalMessage()
  assert.equal(streamed.content[0]?.type === "text" && streamed.content[0].text, "ab")
  const msg = await client.messages.create(base),
    call = msg.content[0]!
  if (call.type !== "tool_use") throw Error("Expected tool use")
  assert.deepEqual(call.input, args)
  const next = await client.messages.create({
    ...base,
    messages: [
      ...base.messages,
      { role: "assistant", content: msg.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "unique result" }] },
    ],
  })
  assert.equal(next.content[0]?.type === "text" && next.content[0].text, "found")
  await assert.rejects(client.messages.create(base), { status: 429 })
  assert.match(JSON.stringify(model.calls[2]?.body), /unique result/)
})

test("Google Gen AI SDK consumes Gemini chunks and submits a functionResponse", async () => {
  await using model = await mockApi({ format: ModelApi.GeminiGenerateContent })
  script(model)
  const client = new GoogleGenAI({
    apiKey: "fixture",
    httpOptions: { baseUrl: model.baseURL, apiVersion: "v1beta", retryOptions: { attempts: 1 } },
  })
  const base = { model: "fixture", contents: "hello" }
  let text = ""
  for await (const chunk of await client.models.generateContentStream(base)) text += chunk.text ?? ""
  assert.equal(text, "ab")
  const res = await client.models.generateContent(base),
    call = res.functionCalls![0]!
  assert.deepEqual(call.args, args)
  const next = await client.models.generateContent({
    ...base,
    contents: [
      { role: "model", parts: [{ functionCall: call }] },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { output: "unique result" } } }] },
    ],
  })
  assert.equal(next.text, "found")
  await assert.rejects(client.models.generateContent(base), /429/)
  assert.match(JSON.stringify(model.calls[2]?.body), /unique result/)
})
