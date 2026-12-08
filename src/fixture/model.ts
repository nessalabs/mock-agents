import { messages, responses, type ModelItem } from "./provider-streams.js"
import { randomUUID } from "node:crypto"
import type { ServerResponse } from "node:http"
import { crc32 } from "node:zlib"
import type { Json, JsonObject } from "../engine/jsonrpc.js"
import { json, listen, routeApi } from "./http.js"
import { Agent, AgentError, ModelApi, type ModelReply, type Script, type StatusReply } from "./script.js"
import { geminiQuota, rateMessage } from "./policies.js"

type Format = ModelApi | "kiro"
export interface ModelRequest {
  fixtureSetup?: "tool-discovery"
  path: string
  body: JsonObject
  background: boolean
  target: string
}
export type ModelStep = Exclude<ModelReply, { type: "crash" }> & { prefix?: string[] }
export const formats: Record<Agent, Format> = {
  claude: ModelApi.AnthropicMessages,
  codex: ModelApi.OpenAIResponses,
  opencode: ModelApi.AnthropicMessages,
  antigravity: ModelApi.GeminiGenerateContent,
  kiro: "kiro",
}
function objects(value: Json | undefined): JsonObject[] {
  if (!value || typeof value !== "object") return []
  if (Array.isArray(value)) return value.flatMap(objects)
  return [value, ...Object.values(value).flatMap(objects)]
}
function problem(res: ServerResponse, format: Format, error: AgentError) {
  const quota = error === AgentError.UsageLimit
  const headers = { "retry-after": "0" }
  switch (format) {
    case "kiro": {
      const type = quota ? "ServiceQuotaExceededException" : "ThrottlingException"
      return json(
        res,
        { __type: type, message: rateMessage, ...(quota ? { reason: "MONTHLY_REQUEST_COUNT" } : {}) },
        quota ? 402 : 429,
        { ...headers, "x-amzn-errortype": type },
      )
    }
    case ModelApi.AnthropicMessages:
      return json(res, { type: "error", error: { type: "rate_limit_error", message: rateMessage } }, 429, headers)
    case ModelApi.GeminiGenerateContent:
      return json(res, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: geminiQuota } }, 429, headers)
    default:
      return json(
        res,
        { error: { type: quota ? "usage_limit_reached" : "rate_limit_exceeded", message: rateMessage } },
        429,
        headers,
      )
  }
}

export function errorType(status: number): string {
  if (status === 400) return "invalid_request_error"
  if (status === 401) return "authentication_error"
  if (status === 402) return "billing_error"
  if (status === 403) return "permission_error"
  if (status === 404) return "not_found_error"
  if (status === 413) return "request_too_large"
  if (status === 429) return "rate_limit_error"
  if (status === 529) return "overloaded_error"
  return "api_error"
}

function statusProblem(res: ServerResponse, format: Format, step: StatusReply) {
  const type = errorType(step.status)
  const message = step.message ?? `mock ${step.status}`
  const headers = step.retryAfterSeconds !== undefined ? { "retry-after": String(step.retryAfterSeconds) } : {}
  switch (format) {
    case "kiro":
      return json(res, { __type: type, message }, step.status, { ...headers, "x-amzn-errortype": type })
    case ModelApi.AnthropicMessages:
      return json(res, { type: "error", error: { type, message } }, step.status, headers)
    case ModelApi.GeminiGenerateContent:
      return json(res, { error: { code: step.status, status: type.toUpperCase(), message } }, step.status, headers)
    default:
      return json(res, { error: { type, code: type, message, param: null } }, step.status, headers)
  }
}

function awsFrame(type: string, data: unknown) {
  const headers = Buffer.concat(
    Object.entries({ ":message-type": "event", ":event-type": type, ":content-type": "application/json" }).map(
      ([key, value]) => {
        const size = Buffer.alloc(2)
        size.writeUInt16BE(Buffer.byteLength(value))
        return Buffer.concat([Buffer.from([key.length]), Buffer.from(key), Buffer.from([7]), size, Buffer.from(value)])
      },
    ),
  )
  const body = Buffer.from(JSON.stringify(data)),
    prefix = Buffer.alloc(12)
  prefix.writeUInt32BE(16 + headers.length + body.length)
  prefix.writeUInt32BE(headers.length, 4)
  prefix.writeUInt32BE(crc32(prefix.subarray(0, 8)), 8)
  const frame = Buffer.concat([prefix, headers, body]),
    checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(frame))
  return Buffer.concat([frame, checksum])
}

function respond(res: ServerResponse, format: Format, request: ModelRequest, step: ModelStep, agent?: Agent) {
  if (step.type === "error") return problem(res, format, step.error)
  if (step.type === "status") return statusProblem(res, format, step)
  if (step.type === "hang") return
  const { body, path } = request
  const id = randomUUID(),
    callId = "call_" + id,
    model = String(body.model ?? "fixture")
  const tool = step.type === "tool" ? step : undefined
  const chunks = step.type === "reply" ? step.chunks : (step.prefix ?? []),
    text = chunks.join("")
  const declarations = objects(body.tools)
  const openCodeName = (tool?.requireApproval ? "fixture_approval_" : "fixture_") + tool?.name
  const match =
    tool &&
    (agent === Agent.OpenCode
      ? declarations.find((t) => t.name === openCodeName)
      : declarations.find(
          (t) =>
            typeof t.name === "string" &&
            (t.name === tool.name ||
              t.name === "mcp__fixture__" + tool.name ||
              t.name === "fixture_" + tool.name ||
              t.name === "mcp_fixture_" + tool.name),
        ))
  const name = String(match?.name ?? tool?.name ?? ""),
    args = tool?.args ?? {}
  const stream = body.stream === true || path.endsWith(":streamGenerateContent")
  const sse = () => res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const send = (value: unknown, event?: string) =>
    res.write((event ? "event: " + event + "\n" : "") + "data: " + JSON.stringify(value) + "\n\n")
  const items: ModelItem[] = chunks.length ? [{ chunks }] : []
  if (tool)
    items.push({
      name,
      args,
      ...(agent === Agent.Codex && name !== "exec_command" ? { namespace: "mcp__fixture" } : {}),
    })
  switch (format) {
    case ModelApi.AnthropicMessages:
      return messages(res, model, id, items, stream)
    case ModelApi.OpenAIResponses:
      return responses(res, model, id, items, stream)
    case ModelApi.OpenAIChatCompletions: {
      const base = { id: "chatcmpl-" + id, model, created: Math.floor(Date.now() / 1000) }
      const finish_reason = tool ? "tool_calls" : "stop"
      const call = { id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }
      if (!stream)
        return json(res, {
          ...base,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason,
              message: {
                role: "assistant",
                content: text || (tool ? null : ""),
                ...(tool ? { tool_calls: [call] } : {}),
              },
            },
          ],
        })
      sse()
      const chunk = (delta: object, finish: string | null = null) =>
        send({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })
      chunk({ role: "assistant" })
      for (const content of chunks) chunk({ content })
      if (tool) chunk({ tool_calls: [{ index: 0, ...call }] })
      chunk({}, finish_reason)
      res.write("data: [DONE]\n\n")
      break
    }
    case ModelApi.GeminiGenerateContent: {
      const parts = [
        ...chunks.map((text) => ({ text })),
        ...(tool
          ? [
              {
                functionCall: {
                  name,
                  args: { ...args, ...(agent === Agent.Antigravity ? { toolSummary: tool.name } : {}) },
                },
              },
            ]
          : []),
      ]
      const candidate = (parts: unknown[], done: boolean) => ({
        candidates: [{ index: 0, content: { role: "model", parts }, ...(done ? { finishReason: "STOP" } : {}) }],
      })
      if (!stream) return json(res, candidate(parts, true))
      sse()
      parts.forEach((part, i) => send(candidate([part], i === parts.length - 1)))
      break
    }
    case "kiro":
      res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" })
      for (const content of chunks) res.write(awsFrame("assistantResponseEvent", { content }))
      if (tool) {
        res.write(awsFrame("toolUseEvent", { name, toolUseId: callId, input: JSON.stringify(args) }))
        res.write(awsFrame("toolUseEvent", { toolUseId: callId, stop: true }))
      }
      res.write(awsFrame("metadataEvent", { stopReason: tool ? "TOOL_USE" : "END_TURN" }))
      break
  }
  res.end()
}

export async function modelServer(format: Format, pick: (call: ModelRequest) => ModelStep, agent?: Agent) {
  const calls: ModelRequest[] = []
  const server = await listen((req, res, raw, path) => {
    const body: JsonObject = raw ? JSON.parse(raw) : {}
    const target = String(req.headers["x-amz-target"] ?? "")
    const routes: Record<Format, boolean> = {
      "anthropic-messages": path === "/v1/messages",
      "openai-responses": path === "/v1/responses",
      "openai-chat-completions": path === "/v1/chat/completions",
      "gemini-generate-content": /^\/v1(beta)?\/models\/[^/]+:(streamGenerateContent|generateContent)$/.test(path),
      kiro: /GenerateAssistantResponse|CreateResponse/.test(target),
    }
    const auxiliary =
      agent !== undefined &&
      ((format === ModelApi.GeminiGenerateContent && /flash-lite/.test(path)) ||
        ((format === ModelApi.AnthropicMessages || format === ModelApi.OpenAIResponses) &&
          !(Array.isArray(body.tools) && body.tools.length)) ||
        (format === "kiro" && !objects(body).some((o) => o.toolSpecification)))
    const call = { path, body, target, background: !routes[format] || auxiliary }
    calls.push(call)
    if (!routes[format]) {
      if (format === "kiro" && /models/i.test(target))
        return json(res, {
          models: [{ modelId: "auto", modelName: "Auto" }],
          defaultModel: { modelId: "auto", modelName: "Auto" },
        })
      if (format === "kiro") return json(res, {})
      if (path === "/v1/messages/count_tokens") return json(res, { input_tokens: 10 })
      if (agent && path.endsWith("/models")) return json(res, { data: [], object: "list" })
      return json(res, { error: "Unmatched model route " + path }, 404)
    }
    if (req.method !== "POST") return json(res, { error: "Expected POST" }, 405)
    respond(res, format, call, auxiliary ? { type: "reply", chunks: ["Fixture title"] } : pick(call), agent)
  }, false)
  return {
    ...server,
    calls,
    baseURL:
      server.url + (format === ModelApi.OpenAIChatCompletions || format === ModelApi.OpenAIResponses ? "/v1" : ""),
  }
}
export function mockApi(): ReturnType<typeof routeApi>
export function mockApi(options: {
  format: ModelApi
}): Promise<Awaited<ReturnType<typeof modelServer>> & { next(step: ModelReply): void }>
export async function mockApi(options?: { format: ModelApi }) {
  if (!options) return routeApi()
  const queue: ModelStep[] = []
  const model = await modelServer(options.format, (call) => {
    const step = queue.shift()
    if (!step) throw new Error("Exhausted model queue for " + call.path)
    return step
  })
  return {
    ...model,
    next(step: ModelReply) {
      if (step.type === "crash") throw new Error("A model request cannot crash a CLI")
      queue.push(structuredClone(step))
    },
  }
}
